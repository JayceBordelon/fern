// One process per turn. Follow-ups resume the chosen harness, model and effort.
// The last reply stays in memory for the driver.
import type { Profile } from './config'
import { loadProfiles, loadRoles } from './config'
import { route } from './router'
import type { Route, Size, Task } from './router'
import type { Usage } from './usage'
import { claudeMcp, codexConfig, harnessEnv, need } from './harness'
import { MAIN } from './ingest'
import type { Agent, Family } from './types'

export type WorkerStatus = 'working' | 'idle' | 'failed' | 'stopped'

type Worker = {
  id: string
  run: string
  role: string
  route: Route
  profile: Profile | null
  full: boolean
  cwd: string
  native: string | null
  status: WorkerStatus
  reply: string | null
  error: string | null
  proc: ReturnType<typeof Bun.spawn> | null
}

export type StartArgs = { task: Task; size?: Size; role?: string; model?: string; profile?: string; prompt?: string; full_access?: boolean; cwd?: string }

export type Sink = {
  started(agent: Agent, harness: string): void
  session(run: string, agent: string, native: string): void
  ended(run: string, agent: string, harness: string, ok: boolean): void
}

const MILESTONE_NOTE = (id: string) =>
  `\n\nProgress: before you start, call the garden MCP tool "milestones" with agent "${id}", done 0, the total number of milestones you plan (3 to 7) and the first one's name as label. Call it again each time you reach one, with done counted up and the next one's name.`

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

  async start(run: string, args: StartArgs) {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('Give the worker its task as prompt.')
    const role = loadRoles().find(one => one.name === (args.role ?? ROLE[args.task]))
    if (args.role !== undefined && !role) throw new Error(`Unknown role "${args.role}". Call roles_list to see them.`)
    const profile = args.profile === undefined ? null : loadProfiles().find(one => one.name === args.profile)
    if (profile === undefined) throw new Error(`No profile named "${args.profile}". See fern profiles.`)
    const choice = route(args.task, args.size ?? 'medium', await this.usage.available(profile), args.model)
    const id = `w${this.next++}`
    const worker: Worker = {
      id, run, role: role?.name ?? args.task, route: choice, profile,
      full: args.full_access === true, cwd: args.cwd ?? process.cwd(),
      native: null, status: 'working', reply: null, error: null, proc: null,
    }
    const prompt = role ? `${role.preamble}\n\n${args.prompt}` : args.prompt
    this.spawn(worker, choice.harness === 'agy' ? prompt : prompt + MILESTONE_NOTE(id))
    this.all.set(id, worker)
    return { worker: id, status: 'working', ...choice }
  }

  send(id: string, message: string) {
    const worker = this.get(id)
    if (worker.status === 'working') throw new Error(`${id} is still working. Poll worker_status until it is idle.`)
    if (worker.native === null) throw new Error(`${id} never started a session, so there is nothing to resume.`)
    this.spawn(worker, message)
  }

  status(id: string) {
    const w = this.get(id)
    return { worker: id, status: w.status, role: w.role, ...w.route, profile: w.profile?.name ?? null, access: w.full ? 'full' : 'workspace', session: w.native, reply: w.reply, error: w.error }
  }

  stop(id: string) {
    const w = this.get(id)
    w.proc?.kill()
    w.status = 'stopped'
  }

  stopAll() {
    for (const w of this.all.values()) if (w.status === 'working') this.stop(w.id)
  }

  private get(id: string) {
    const w = this.all.get(id)
    if (w === undefined) throw new Error(`No worker "${id}".`)
    return w
  }

  private spawn(w: Worker, prompt: string) {
    const { harness, model, effort } = w.route
    const exe = this.executable(harness)
    const resume = w.native
    let cmd: string[]
    if (harness === 'codex') {
      const access = w.full ? ['--dangerously-bypass-approvals-and-sandbox'] : resume === null ? ['-s', 'workspace-write'] : ['-c', 'sandbox_mode="workspace-write"']
      cmd = [exe, 'exec', ...(resume === null ? [] : ['resume']), '--json', '--skip-git-repo-check', '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, ...access, ...codexConfig(w.run, w.id), ...(resume === null ? [] : [resume]), prompt]
    } else if (harness === 'agy') {
      const access = w.full ? ['--dangerously-skip-permissions'] : ['--sandbox', '--mode', 'accept-edits']
      cmd = [exe, '--output-format', 'stream-json', '--model', model, '--effort', effort, ...access, ...(resume === null ? [] : ['--conversation', resume]), '-p', prompt]
    } else {
      const access = w.full ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']
      cmd = [exe, '-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', effort, ...access, '--mcp-config', claudeMcp(w.run, w.id), ...(resume === null ? [] : ['--resume', resume]), '--', prompt]
    }
    const proc = Bun.spawn(cmd, { cwd: w.cwd, env: harnessEnv(harness, w.profile, w.run, w.id), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    w.proc = proc
    w.status = 'working'
    w.reply = null
    w.error = null
    const family: Family = model.startsWith('claude-') ? 'anthropic' : harness === 'codex' ? 'openai' : 'neutral'
    this.sink.started({
      run_id: w.run, agent_id: w.id, parent_id: MAIN, role: w.role, family, model, effort,
      profile: w.profile?.label ?? null, access: w.full ? 'full' : null, first_ms: Date.now(),
    }, source(harness))
    void this.read(w, proc, harness)
  }

  private async read(w: Worker, proc: ReturnType<typeof Bun.spawn>, harness: Route['harness']) {
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true })
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) this.line(w, line, harness)
    }
    if (buffered) this.line(w, buffered, harness)
    const code = await proc.exited
    const stderr = (await new Response(proc.stderr as ReadableStream).text()).trim().split('\n').filter(Boolean).at(-1) ?? ''
    if (w.status === 'stopped') return this.sink.ended(w.run, w.id, source(harness), false)
    if (harness === 'agy' && code === 0 && w.reply === null) w.error ??= 'agy returned no result'
    const ok = code === 0 && w.error === null
    w.status = ok ? 'idle' : 'failed'
    if (!ok) w.error = w.error ?? (stderr || `exited with code ${code}`)
    this.sink.ended(w.run, w.id, source(harness), ok)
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
