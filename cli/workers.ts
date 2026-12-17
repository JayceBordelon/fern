// Workers: a Codex or Claude run that any driver starts over MCP and polls, each its own process. Codex runs as
// `codex exec --json` and goes on with `codex exec resume`, Claude as `claude -p --output-format stream-json` and
// goes on with `--resume`. A worker writes in its workspace and nowhere else unless its task asked for full access.
// Its last reply is kept in memory for the driver and never written down.
import type { Candidate, Profile, Role } from './config'
import { PROVIDER_HARNESS, loadProfiles, loadRoles, ordered } from './config'
import { claudeMcp, codexConfig, harnessEnv, need } from './harness'
import { MAIN } from './ingest'
import type { Agent, Family } from './types'

export type WorkerStatus = 'working' | 'idle' | 'failed' | 'stopped'

type Worker = {
  id: string
  run: string
  role: Role
  candidate: Candidate
  profile: Profile | null
  full: boolean
  cwd: string
  native: string | null
  status: WorkerStatus
  reply: string | null
  error: string | null
  proc: ReturnType<typeof Bun.spawn> | null
}

export type StartArgs = { role?: string; model?: string; profile?: string; prompt?: string; full_access?: boolean; cwd?: string }

export type Sink = {
  started(agent: Agent, harness: string): void
  session(run: string, agent: string, native: string): void
  ended(run: string, agent: string, harness: string, ok: boolean): void
}

const MILESTONE_NOTE = (id: string) =>
  `\n\nProgress: before you start, call the garden MCP tool "milestones" with agent "${id}", done 0, the total number of milestones you plan (3 to 7) and the first one's name as label. Call it again each time you reach one, with done counted up and the next one's name.`

export function pickList(role: Role) {
  return ordered(role)
    .map((c, i) => `${i + 1}. ${c.model} (${c.provider}, effort ${c.effort}${c.profile ? `, profile ${c.profile}` : ''}${c.cost ? `, ${c.cost}` : ''})${i === 0 ? ' recommended' : ''}: ${c.when}`)
    .join('\n')
}

export class Workers {
  private all = new Map<string, Worker>()
  private next = 1

  constructor(private sink: Sink) {}

  start(run: string, args: StartArgs): string {
    const roles = loadRoles()
    const role = roles.find(one => one.name === args.role)
    if (role === undefined) throw new Error(`Unknown role "${args.role ?? ''}". Roles: ${roles.map(one => one.name).join(', ')}. Call roles_list to see them.`)
    if (args.model === undefined || args.model === '') {
      throw new Error(`No model chosen for role "${role.name}". Ask the user which model to use, offering these, recommended first:\n${pickList(role)}\nThen call worker_start again with their pick as model.`)
    }
    const candidate = role.candidates.find(one => one.model === args.model && (args.profile === undefined || one.profile === undefined || one.profile === args.profile))
    if (candidate === undefined) throw new Error(`"${args.model}" is not a candidate for role "${role.name}". Offer the user these:\n${pickList(role)}\nTo use another model, add it to the role with fern roles edit.`)
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('Give the worker its task as prompt.')
    const harness = PROVIDER_HARNESS[candidate.provider]!
    const profileName = args.profile ?? candidate.profile
    const profile = profileName === undefined ? null : (loadProfiles().find(one => one.name === profileName) ?? null)
    if (profileName !== undefined && profile === null) throw new Error(`No profile named "${profileName}". See fern profiles.`)
    if (profile !== null && profile.harness !== harness) throw new Error(`Profile "${profile.name}" is for ${profile.harness}, but ${candidate.model} runs on ${harness}.`)
    need(harness)
    const id = `w${this.next++}`
    const worker: Worker = { id, run, role, candidate, profile, full: args.full_access === true, cwd: args.cwd ?? process.cwd(), native: null, status: 'working', reply: null, error: null, proc: null }
    this.all.set(id, worker)
    const family: Family = candidate.provider === 'anthropic' ? 'anthropic' : candidate.provider === 'openai' ? 'openai' : 'neutral'
    this.sink.started(
      { run_id: run, agent_id: id, parent_id: MAIN, role: role.name, family, model: candidate.model, effort: candidate.effort, profile: profile?.label ?? null, access: worker.full ? 'full' : null, first_ms: Date.now() },
      harness === 'claude' ? 'claude-code' : 'codex',
    )
    this.spawn(worker, `${role.preamble}\n\n${args.prompt}${MILESTONE_NOTE(id)}`)
    return id
  }

  send(id: string, message: string) {
    const worker = this.get(id)
    if (worker.status === 'working') throw new Error(`${id} is still working. Poll worker_status until it is idle.`)
    if (worker.native === null) throw new Error(`${id} never started a session, so there is nothing to resume.`)
    worker.status = 'working'
    worker.reply = null
    worker.error = null
    const harness = PROVIDER_HARNESS[worker.candidate.provider]!
    this.sink.started({ run_id: worker.run, agent_id: id, parent_id: MAIN, role: worker.role.name, family: harness === 'claude' ? 'anthropic' : 'openai', model: worker.candidate.model, effort: worker.candidate.effort, profile: worker.profile?.label ?? null, access: worker.full ? 'full' : null, first_ms: Date.now() }, harness === 'claude' ? 'claude-code' : 'codex')
    this.spawn(worker, message)
  }

  status(id: string) {
    const w = this.get(id)
    return { worker: id, status: w.status, role: w.role.name, model: w.candidate.model, effort: w.candidate.effort, profile: w.profile?.name ?? null, access: w.full ? 'full' : 'workspace', session: w.native, reply: w.reply, error: w.error }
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
    const harness = PROVIDER_HARNESS[w.candidate.provider]!
    const resume = w.native
    const c = w.candidate
    let cmd: string[]
    if (harness === 'codex') {
      const access = w.full ? ['--dangerously-bypass-approvals-and-sandbox'] : resume === null ? ['-s', 'workspace-write'] : ['-c', 'sandbox_mode="workspace-write"']
      cmd = [need('codex'), 'exec', ...(resume === null ? [] : ['resume']), '--json', '--skip-git-repo-check', '-m', c.model, '-c', `model_reasoning_effort=${JSON.stringify(c.effort)}`, ...access, ...codexConfig(w.run, w.id), ...(resume === null ? [] : [resume]), prompt]
    } else {
      const access = w.full ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']
      cmd = [need('claude'), '-p', '--output-format', 'stream-json', '--verbose', '--model', c.model, '--effort', c.effort, ...access, '--mcp-config', claudeMcp(w.run, w.id), ...(resume === null ? [] : ['--resume', resume]), prompt]
    }
    const proc = Bun.spawn(cmd, { cwd: w.cwd, env: harnessEnv(harness, w.profile, w.run, w.id), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    w.proc = proc
    void this.read(w, proc, harness)
  }

  private async read(w: Worker, proc: ReturnType<typeof Bun.spawn>, harness: 'claude' | 'codex') {
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true })
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) this.line(w, line, harness)
    }
    const code = await proc.exited
    const stderr = (await new Response(proc.stderr as ReadableStream).text()).trim().split('\n').filter(Boolean).at(-1) ?? ''
    if (w.status === 'stopped') return this.sink.ended(w.run, w.id, harness === 'claude' ? 'claude-code' : 'codex', false)
    const ok = code === 0 && w.error === null
    w.status = ok ? 'idle' : 'failed'
    if (!ok) w.error = w.error ?? (stderr || `exited with code ${code}`)
    this.sink.ended(w.run, w.id, harness === 'claude' ? 'claude-code' : 'codex', ok)
  }

  private line(w: Worker, line: string, harness: 'claude' | 'codex') {
    if (line.trim() === '') return
    let m: { type?: string; subtype?: string; thread_id?: string; session_id?: string; result?: string; is_error?: boolean; item?: { type?: string; text?: string }; error?: { message?: string }; message?: string }
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    const native = harness === 'codex' ? (m.type === 'thread.started' ? m.thread_id : undefined) : m.type === 'system' && m.subtype === 'init' ? m.session_id : undefined
    if (native !== undefined && native !== w.native) {
      w.native = native
      this.sink.session(w.run, w.id, native)
    }
    if (harness === 'codex') {
      if (m.type === 'item.completed' && m.item?.type === 'agent_message') w.reply = m.item.text ?? null
      if (m.type === 'turn.failed') w.error = m.error?.message ?? 'turn failed'
      if (m.type === 'error') w.error = m.message ?? 'error'
    } else if (m.type === 'result') {
      w.reply = m.result ?? null
      if (m.is_error === true) w.error = m.result ?? 'error'
    }
  }
}
