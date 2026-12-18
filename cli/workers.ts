// One process per turn. Follow-ups resume the chosen harness, model and effort.
// The last reply stays in memory for the driver.
import { loadRoles } from './config'
import { route } from './router'
import type { Route, Size, Task } from './router'
import type { Usage } from './usage'
import { claudeMcp, codexConfig, harnessEnv, need } from './harness'
import { MAIN, cleanTitle } from './ingest'
import type { Agent, Family } from './types'

export type WorkerStatus = 'working' | 'idle' | 'failed' | 'stopped'
type Finish = { worker: string; status: Exclude<WorkerStatus, 'working'>; reply: string | null; error: string | null }

type Worker = {
  id: string
  run: string
  owner: string | null
  role: string
  title: string
  route: Route
  full: boolean
  cwd: string
  native: string | null
  status: WorkerStatus
  reply: string | null
  error: string | null
  proc: ReturnType<typeof Bun.spawn> | null
}

export type StartArgs = { task: Task; title?: string; size?: Size; role?: string; model?: string; prompt?: string; full_access?: boolean; cwd?: string }

export type Sink = {
  started(agent: Agent, harness: string): void
  session(run: string, agent: string, native: string): void
  ended(run: string, owner: string | null, harness: string, result: Finish): void
}

// Harnesses wired to the garden MCP server. Flip agy to true once it receives the garden MCP config.
const HAS_GARDEN_MCP: Readonly<Record<Route['harness'], boolean>> = { claude: true, codex: true, agy: false }

const MILESTONE_NOTE = (id: string) =>
  [
    '',
    '',
    'Progress milestones (required):',
    `1. Before starting work, plan 3 to 7 short milestones covering this task and call the garden MCP tool "milestones" with agent "${id}", done 0, total set to your milestone count, and label set to the first milestone.`,
    `2. Report each milestone the moment you reach it by calling "milestones" with agent "${id}", done incremented, total, and label set to the next milestone (or the last one when done equals total). Never save reports for the end.`,
    '3. Pass an optional "title" argument (short plain-language task name, under 40 chars) if you want to refine the task title as you learn more.',
  ].join('\n')

const ROLE: Record<Task, string> = {
  explore: 'explorer', research: 'researcher', implement: 'implementer', implement_hard: 'implementer-hard',
  review: 'reviewer', long_horizon: 'long-horizon', quick: 'quick-lookup',
}

function source(harness: Route['harness']) {
  return harness === 'claude' ? 'claude-code' : harness
}

export class Workers {
  private all = new Map<string, Worker>()
  private next = 1

  constructor(private sink: Sink, private usage: Pick<Usage, 'available'>, private executable = need) {}

  async start(run: string, args: StartArgs, owner: string | null) {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('Give the worker its task as prompt.')
    const title = cleanTitle(args.title)
    if (title === null) throw new Error('Give the worker a short plain-language title.')
    const role = loadRoles().find(one => one.name === (args.role ?? ROLE[args.task]))
    if (args.role !== undefined && !role) throw new Error(`Unknown role "${args.role}". Call roles_list to see them.`)
    const choice = route(args.task, args.size ?? 'medium', await this.usage.available(), args.model)
    const id = `w${this.next++}`
    const worker: Worker = {
      id, run, owner, role: role?.name ?? args.task, title, route: choice,
      full: args.full_access === true, cwd: args.cwd ?? process.cwd(),
      native: null, status: 'working', reply: null, error: null, proc: null,
    }
    const prompt = role ? `${role.preamble}\n\n${args.prompt}` : args.prompt
    this.spawn(worker, HAS_GARDEN_MCP[choice.harness] ? prompt + MILESTONE_NOTE(id) : prompt)
    this.all.set(id, worker)
    return { worker: id, status: 'working', ...choice }
  }

  send(run: string, id: string, message: string) {
    const worker = this.get(run, id)
    if (worker.status === 'working') throw new Error(`${id} is still working. Wait for it to finish.`)
    if (worker.native === null) throw new Error(`${id} never started a session, so there is nothing to resume.`)
    this.spawn(worker, message)
  }

  status(run: string, id: string) {
    const w = this.get(run, id)
    return { worker: id, title: w.title, status: w.status, role: w.role, ...w.route, access: w.full ? 'full' : 'workspace', session: w.native, reply: w.reply, error: w.error }
  }

  retitle(run: string, id: string, title: string) {
    const w = this.all.get(id)
    if (w?.run === run) w.title = title
  }

  stop(run: string, id: string) {
    const w = this.get(run, id)
    if (w.status !== 'working') throw new Error(`${id} is already ${w.status}.`)
    w.proc?.kill()
    this.finish(w, 'stopped')
  }

  stopAll() {
    for (const w of this.all.values()) if (w.status === 'working') this.stop(w.run, w.id)
  }

  private get(run: string, id: string) {
    const w = this.all.get(id)
    if (w?.run !== run) throw new Error(`No worker "${id}" in this run.`)
    return w
  }

  // Detach the process before reporting. Its last output or exit after a stop belongs to the old turn.
  private finish(w: Worker, status: Finish['status']) {
    w.proc = null
    w.status = status
    this.sink.ended(w.run, w.owner, source(w.route.harness), { worker: w.id, status, reply: w.reply, error: w.error })
  }

  private command(w: Worker, prompt: string) {
    const { harness, model, effort } = w.route
    const exe = this.executable(harness)
    const resume = w.native
    if (harness === 'codex') {
      const access = w.full ? ['--dangerously-bypass-approvals-and-sandbox'] : resume === null ? ['-s', 'workspace-write'] : ['-c', 'sandbox_mode="workspace-write"']
      return [exe, 'exec', ...(resume === null ? [] : ['resume']), '--json', '--skip-git-repo-check', '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, ...access, ...codexConfig(w.run, w.id), ...(resume === null ? [] : [resume]), prompt]
    }
    if (harness === 'agy') {
      const access = w.full ? ['--dangerously-skip-permissions'] : ['--sandbox', '--mode', 'auto']
      return [exe, '--output-format', 'stream-json', '--model', model, '--effort', effort, ...access, ...(resume === null ? [] : ['--conversation', resume]), '-p', prompt]
    }
    const access = w.full ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']
    return [exe, '-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', effort, ...access, '--mcp-config', claudeMcp(w.run, w.id), ...(resume === null ? [] : ['--resume', resume]), '--', prompt]
  }

  // A launch that cannot start throws to the caller. Once it runs, the turn finishes exactly once.
  private spawn(w: Worker, prompt: string) {
    const { harness, model, effort } = w.route
    const proc = Bun.spawn(this.command(w, prompt), { cwd: w.cwd, env: harnessEnv(harness, w.run, w.id), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    w.proc = proc
    w.status = 'working'
    w.reply = null
    w.error = null
    const family: Family = model.startsWith('claude-') ? 'anthropic' : harness === 'codex' ? 'openai' : 'neutral'
    this.sink.started({
      run_id: w.run, agent_id: w.id, parent_id: MAIN, role: w.role, title: w.title, family, model, effort,
      access: w.full ? 'full' : null, first_ms: Date.now(),
    }, source(harness))
    void this.turn(w, proc, harness)
  }

  private async turn(w: Worker, proc: ReturnType<typeof Bun.spawn>, harness: Route['harness']) {
    try {
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr as ReadableStream).text(), this.read(w, proc, harness)])
      if (w.proc !== proc) return
      if (harness === 'agy' && code === 0 && w.reply === null) w.error ??= 'agy returned no result'
      if (code !== 0) w.error ??= stderr.trim().split('\n').at(-1) || `exited with code ${code}`
    } catch (error) {
      if (w.proc !== proc) return
      proc.kill()
      w.error = (error as Error).message
    }
    this.finish(w, w.error === null ? 'idle' : 'failed')
  }

  private async read(w: Worker, proc: ReturnType<typeof Bun.spawn>, harness: Route['harness']) {
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      if (w.proc !== proc) return
      buffered += decoder.decode(chunk, { stream: true })
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) this.line(w, line, harness)
    }
    if (w.proc === proc) this.line(w, buffered + decoder.decode(), harness)
  }

  private line(w: Worker, line: string, harness: Route['harness']) {
    if (line.trim() === '') return
    let m: {
      type?: string; subtype?: string; thread_id?: string; session_id?: string; is_error?: boolean
      item?: { type?: string; text?: string }; error?: { message?: string }; message?: string
      event?: string; conversation_id?: string
      result?: string | { conversation_id?: string; status?: string; response?: string; error?: string }
    }
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    let native: string | undefined
    if (harness === 'codex' && m.type === 'thread.started') native = m.thread_id
    if (harness === 'claude' && m.type === 'system' && m.subtype === 'init') native = m.session_id
    if (harness === 'agy' && m.event === 'init') native = m.conversation_id
    if (harness === 'agy' && m.event === 'result' && m.result && typeof m.result === 'object') {
      native = m.result.conversation_id
      if (m.result.status === 'SUCCESS') w.reply = m.result.response ?? null
      else w.error = m.result.error ?? 'agy turn failed'
    }
    if (native !== undefined && native !== w.native) {
      w.native = native
      this.sink.session(w.run, w.id, native)
    }
    if (harness === 'codex') {
      if (m.type === 'item.completed' && m.item?.type === 'agent_message') w.reply = m.item.text ?? null
      if (m.type === 'turn.failed') w.error = m.error?.message ?? 'turn failed'
      if (m.type === 'error') w.error = m.message ?? 'error'
    } else if (harness === 'claude' && m.type === 'result') {
      w.reply = typeof m.result === 'string' ? m.result : null
      if (m.is_error === true) w.error = w.reply ?? 'error'
    }
  }
}
