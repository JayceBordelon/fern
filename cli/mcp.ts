// The garden's MCP tools, served over streamable HTTP at /mcp: milestones, roles_list and the worker tools. A
// request names its run in the X-Fern-Run header (and a worker its own id in X-Fern-Agent), which Fern sets when it
// launches a harness.
import { loadRoles, ordered } from './config'
import type { StartArgs, Workers } from './workers'

export const ASK_FIRST =
  'Before you give a worker its task, ask the user which model to use: offer the role\'s candidates from roles_list as a pick list, the recommended one first (in Claude Code with the AskUserQuestion tool, elsewhere with the harness\'s own way of asking).'

const TOOLS = [
  {
    name: 'milestones',
    description:
      'Report progress as milestones so the person watching the garden sees a track fill. Call it with done 0, total and the first milestone as label before starting, then again each time one is reached. Workers started by Fern are known by their own id, so agent can be left out there.',
    inputSchema: { type: 'object', properties: { agent: { type: 'string', description: 'The worker or subagent id' }, done: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 1 }, label: { type: 'string', description: 'The milestone being worked on' } }, required: ['done', 'total', 'label'] },
  },
  {
    name: 'roles_list',
    description: `List the worker roles the user configured, each with its purpose and candidate models, recommended first. ${ASK_FIRST}`,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'worker_start',
    description: `Start a worker on a task and return its id at once. It runs in the background: poll worker_status. ${ASK_FIRST} Without model this returns an error listing the choices to offer. Workers write only in their workspace unless full_access is true, which the garden marks plainly: set it only when the user asked for it for this task.`,
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string' },
        model: { type: 'string', description: 'The model the user picked from the role\'s candidates' },
        profile: { type: 'string', description: 'A Fern profile, when the user picked one' },
        prompt: { type: 'string', description: 'The task' },
        full_access: { type: 'boolean', description: 'Only when the user asked for full access for this task' },
        cwd: { type: 'string', description: 'The workspace, default the garden\'s working directory' },
      },
      required: ['role', 'prompt'],
    },
  },
  { name: 'worker_status', description: 'A worker\'s status (working, idle, failed or stopped), its last reply once idle, and its error once failed.', inputSchema: { type: 'object', properties: { worker: { type: 'string' } }, required: ['worker'] } },
  { name: 'worker_send', description: 'Send an idle worker a follow-up message in the same session. Poll worker_status for its reply.', inputSchema: { type: 'object', properties: { worker: { type: 'string' }, message: { type: 'string' } }, required: ['worker', 'message'] } },
  { name: 'worker_stop', description: 'Stop a working worker.', inputSchema: { type: 'object', properties: { worker: { type: 'string' } }, required: ['worker'] } },
]

export type Milestones = (run: string, agent: string, done: number, total: number, label: string) => void

type Rpc = { jsonrpc: '2.0'; id?: string | number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } }

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) })

function call(name: string, args: Record<string, unknown>, run: string | null, agent: string | null, workers: Workers, milestones: Milestones) {
  if (name === 'roles_list') return { roles: loadRoles().map(role => ({ name: role.name, purpose: role.purpose, candidates: ordered(role).map((c, i) => ({ ...c, recommended: i === 0 })) })), ask_first: ASK_FIRST }
  if (run === null) throw new Error('No run: this harness was not launched by fern start, so the garden does not know which run you are. Launch it with fern start.')
  if (name === 'milestones') {
    const who = typeof args.agent === 'string' && args.agent !== '' ? args.agent : agent
    if (who === null) throw new Error('Name the agent: a worker id or a subagent id.')
    const done = Number(args.done)
    const total = Number(args.total)
    if (!Number.isInteger(done) || !Number.isInteger(total) || total < 1 || done < 0 || done > total) throw new Error('done and total must be whole numbers with 0 <= done <= total and total >= 1.')
    milestones(run, who, done, total, String(args.label ?? ''))
    return `${who}: ${done}/${total}`
  }
  if (name === 'worker_start') return { worker: workers.start(run, args as StartArgs), status: 'working' }
  const id = String(args.worker ?? '')
  if (name === 'worker_status') return workers.status(id)
  if (name === 'worker_send') {
    workers.send(id, String(args.message ?? ''))
    return { worker: id, status: 'working' }
  }
  if (name === 'worker_stop') {
    workers.stop(id)
    return { worker: id, status: 'stopped' }
  }
  throw new Error(`No tool named ${name}.`)
}

// One JSON-RPC message in, its answer out, or null for a notification.
export function handle(msg: Rpc, run: string | null, agent: string | null, workers: Workers, milestones: Milestones, version: string) {
  if (msg.id === undefined) return null
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fern-garden', version } })
  if (msg.method === 'ping') return reply({})
  if (msg.method === 'tools/list') return reply({ tools: TOOLS })
  if (msg.method === 'tools/call') {
    try {
      return reply(text(call(msg.params?.name ?? '', msg.params?.arguments ?? {}, run, agent, workers, milestones)))
    } catch (error) {
      return reply(text((error as Error).message, true))
    }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
}
