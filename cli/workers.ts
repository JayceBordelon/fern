// One process per turn. Follow-ups resume the chosen harness, model and effort.
// The last reply stays in memory for the driver.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { loadRoles } from './config'
import { buildDoing, buildFailure, catalogModelId, failureUuid, snapshotFiles } from './failures'
import type { Blame, DetectedBy, DriverInfo, FailureKind, FailureRecord, FileSnap } from './failures'
import { commit, inspectGit } from './git'
import { agyWorkspace, claudeMcp, codexConfig, harnessEnv, need } from './harness'
import { cleanTitle } from './ingest'
import { Lines } from './lines'
import { quotaReset, route } from './router'
import type { Availability, Failure as RouterFailure, Route, Size, Task } from './router'
import type { Agent, Event, Family } from './types'
import type { Usage } from './usage'

export type WorkerStatus = 'working' | 'idle' | 'failed' | 'stopped'
type Finish = { worker: string; status: Exclude<WorkerStatus, 'working'>; reply: string | null; error: string | null }

export function groupAlive(pid: number): boolean {
  try { process.kill(process.platform === 'win32' ? pid : -pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal) }
  catch { try { process.kill(pid, signal) } catch {} }
}

export async function killTree(pid: number, timeoutMs = 1500): Promise<boolean> {
  signalGroup(pid, 'SIGTERM')
  const soft = Date.now() + timeoutMs
  while (groupAlive(pid) && Date.now() < soft) await Bun.sleep(25)
  if (groupAlive(pid)) {
    signalGroup(pid, 'SIGKILL')
    const hard = Date.now() + 500
    while (groupAlive(pid) && Date.now() < hard) await Bun.sleep(25)
  }
  return !groupAlive(pid)
}

type Worker = {
  id: string
  run: string
  owner: string | null
  task: Task
  size: Size
  role: string
  title: string
  startTitle: string
  sharingUser: string | null
  prompt: string
  route: Route
  available: Availability
  full: boolean
  cwd: string
  repo: string | null
  baseSha: string | null
  headSha: string | null
  committing: boolean
  beforeFiles: FileSnap | null
  startedMs: number
  events: Event[]
  turn: number
  capturedTurn: number
  retried: boolean
  native: string | null
  status: WorkerStatus
  reply: string | null
  error: string | null
  proc: ChildProcess | null
  pid: number | null
  cleanDir: (() => void) | null
}

export type StartArgs = { task: Task; title?: string; size?: Size; role?: string; model?: string; prompt?: string; full_access?: boolean; cwd?: string }

export type Sink = {
  started(agent: Agent, harness: string): void | Promise<void>
  session(run: string, agent: string, native: string): void
  ended(run: string, owner: string | null, harness: string, result: Finish): void
  failures?(): readonly RouterFailure[] | Promise<readonly RouterFailure[]>
  sharingUser(): string | null
  driver?(run: string): DriverInfo | null
  noteFailure?(failure: RouterFailure, id: string): void
  failed?(record: FailureRecord, user: string): boolean | void | Promise<boolean | void>
}

export const WORKER_NOTE = (id: string) =>
  [
    '',
    '',
    'Do the work yourself. Never delegate to subagents or start other workers.',
    'When asked to commit, use the garden MCP tool "commit" with a message. It stages all changes in this working tree. Check the diff first.',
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

const QUOTA = /\b(?:quota (?:has been |is )?(?:reached|exceeded|exhausted|depleted)|(?:usage|rate) limit (?:reached|exceeded)|hit your usage limit|out of quota|quota_exceeded|insufficient_quota)\b/i

function errorText(error: string | { message?: string } | undefined) {
  return typeof error === 'string' ? error : error?.message
}

function captureFailed() {
  console.error('fern: could not save a worker failure for sharing')
}

function workerFailure(w: Worker, at: number): RouterFailure {
  return { model: catalogModelId(w.route.harness, w.route.model)!, task: w.task, at, blame: 'worker' }
}

export class Workers {
  private all = new Map<string, Worker>()
  private captures = new Set<Promise<void>>()
  private next = 1

  constructor(private sink: Sink, private usage: Pick<Usage, 'available'>, private executable = need) {}

  async start(run: string, args: StartArgs, owner: string | null) {
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('Give the worker its task as prompt.')
    const title = cleanTitle(args.title)
    if (title === null) throw new Error('Give the worker a short plain-language title.')
    const role = loadRoles().find(one => one.name === (args.role ?? ROLE[args.task]))
    if (args.role !== undefined && !role) throw new Error(`Unknown role "${args.role}". Call roles_list to see them.`)

    const size: Size = args.size ?? 'medium'
    const available = await this.usage.available()
    const currentFailures = await this.sink.failures?.() ?? []
    const prev = this.retryCandidate(run, args.task, title)
    const rewritten = prev !== undefined && args.prompt.trim() !== prev.prompt.trim()

    const retry = prev && prev.capturedTurn !== prev.turn
    const failures = retry && !rewritten ? [...currentFailures, workerFailure(prev, Date.now())] : currentFailures
    const choice = route(args.task, size, available, failures, args.model)
    if (prev) prev.retried = true
    if (retry) {
      const badBrief = rewritten && choice.harness === prev.route.harness && choice.model === prev.route.model
      await this.recordFailure(prev, {
        detected_by: 'retry',
        blame: badBrief ? 'orchestrator' : 'worker',
        kind: badBrief ? 'incomplete' : 'wrong_result',
        explanation: badBrief ? 'retried with rewritten brief' : 'retried task',
      }).catch(captureFailed)
    }

    const cwd = args.cwd ?? process.cwd()
    const git = await inspectGit(cwd)
    const sharingUser = this.sink.sharingUser()
    const beforeFiles = sharingUser && git.base_sha === null ? await snapshotFiles(cwd) : null
    const id = `w${this.next++}`
    const worker: Worker = {
      id, run, owner, task: args.task, size, role: role?.name ?? args.task, title, prompt: args.prompt, route: choice, available,
      full: args.full_access === true, cwd, startTitle: title, sharingUser,
      repo: git.repo, baseSha: git.base_sha, headSha: null, committing: false, beforeFiles,
      startedMs: Date.now(), events: [], turn: 0, capturedTurn: 0, retried: false,
      native: null, status: 'working', reply: null, error: null, proc: null, pid: null, cleanDir: null,
    }
    const prompt = role ? `${role.preamble}\n\n${args.prompt}` : args.prompt
    this.all.set(id, worker)
    try {
      await this.spawn(worker, prompt + WORKER_NOTE(id))
    } catch (error) {
      this.all.delete(id)
      throw error
    }
    return { worker: id, status: 'working', ...choice }
  }

  async commit(run: string, id: string, message: string) {
    const worker = this.get(run, id)
    if (worker.status !== 'working' || !worker.proc) throw new Error('Only a running worker can commit.')
    if (worker.committing) throw new Error('A commit is already in progress.')
    worker.committing = true
    try {
      worker.headSha = await commit(worker.cwd, message)
      return { sha: worker.headSha }
    } finally {
      worker.committing = false
    }
  }

  async send(run: string, id: string, message: string) {
    const worker = this.get(run, id)
    if (worker.status === 'working') throw new Error(`${id} is still working. Wait for it to finish.`)
    if (worker.native === null) throw new Error(`${id} never started a session, so there is nothing to resume.`)
    if (worker.status === 'idle' && worker.capturedTurn !== worker.turn) {
      await this.recordFailure(worker, { detected_by: 'follow_up', blame: 'worker', kind: 'incomplete', explanation: message }).catch(captureFailed)
    }
    await this.spawn(worker, message)
  }

  async reportFailure(run: string, id: string, kind: FailureKind, explanation: string, blame: Blame) {
    const worker = this.get(run, id)
    if (worker.owner !== null) throw new Error('Only the main driver can report a worker failure.')
    if (worker.status === 'working') throw new Error('Wait for the worker to finish before reporting a failure.')
    return this.recordFailure(worker, { detected_by: 'user', blame, kind, explanation })
  }

  status(run: string, id: string) {
    const w = this.get(run, id)
    return { worker: id, title: w.title, status: w.status, role: w.role, ...w.route, access: w.full ? 'full' : 'workspace', session: w.native, reply: w.reply, error: w.error }
  }

  // Keep only recent, deduplicated events. Tool durations never need a SQLite column.
  observe(event: Event) {
    const worker = this.all.get(event.agent_id)
    if (worker?.run !== event.run_id || !worker.sharingUser) return
    worker.events.unshift(event)
    if (worker.events.length > 128) worker.events.pop()
  }

  retitle(run: string, id: string, title: string) {
    const w = this.all.get(id)
    if (w?.run === run) w.title = title
  }

  prune(expired: Set<string>) {
    for (const [id, worker] of this.all) {
      if (expired.has(worker.run) && worker.status !== 'working' && worker.pid === null) {
        worker.cleanDir?.()
        worker.cleanDir = null
        this.all.delete(id)
      }
    }
  }

  list() {
    for (const w of this.all.values()) {
      if (w.status !== 'working' && w.pid !== null && !groupAlive(w.pid)) w.pid = null
    }
    return [...this.all.values()].map(w => ({
      id: w.id, run: w.run, role: w.role, harness: w.route.harness, model: w.route.model, status: w.status,
      pid: w.pid,
    }))
  }

  async stop(run: string, id: string) {
    const w = this.get(run, id)
    if (w.status !== 'working') throw new Error(`${id} is already ${w.status}.`)
    const pid = w.pid
    this.finish(w, 'stopped')
    if (pid !== null && await killTree(pid) && w.pid === pid) w.pid = null
    w.cleanDir?.()
    w.cleanDir = null
  }

  async stopAll() {
    const pids: number[] = []
    for (const w of this.all.values()) {
      if (w.pid !== null && (w.status === 'working' || groupAlive(w.pid))) pids.push(w.pid)
      if (w.status === 'working') this.finish(w, 'stopped')
    }
    await Promise.all(pids.map(pid => killTree(pid)))
    for (const w of this.all.values()) {
      w.cleanDir?.()
      w.cleanDir = null
    }
    await this.flushCaptures()
  }

  async flushCaptures() {
    await Promise.allSettled([...this.captures])
  }

  private retryCandidate(run: string, task: Task, title: string): Worker | undefined {
    let match: Worker | undefined
    for (const w of this.all.values()) {
      if (w.run === run && w.task === task && (w.startTitle === title || w.title === title) && w.status !== 'working' && !w.retried) match = w
    }
    return match
  }

  private async recordFailure(
    w: Worker,
    opts: { detected_by: DetectedBy; blame: Blame; kind: FailureKind; explanation: string | null },
  ) {
    w.capturedTurn = w.turn
    const at = Date.now()
    const id = failureUuid(w.run, w.id)
    const driver = opts.blame === 'orchestrator' ? this.sink.driver?.(w.run) : null
    const model = catalogModelId(driver?.harness, driver?.model)
    const failure: RouterFailure = opts.blame === 'worker' ? workerFailure(w, at) : {
      model: model ?? 'model not reported', task: w.task, at, blame: opts.blame,
    }
    if (opts.detected_by === 'worker_failed' && opts.kind === 'too_costly') {
      failure.quotaUntil = quotaReset(failure.model, w.available, opts.explanation!, at)
    }
    this.sink.noteFailure?.(failure, id)
    const user = w.sharingUser
    if (!user || this.sink.sharingUser() !== user) return { id, shared: false }

    const { reply, error, title } = w
    const trace = buildDoing(w.startedMs, w.events)
    const record = await buildFailure({
      id, at, title, reply, error, ...opts,
      cwd: w.cwd,
      task: w.task,
      size: w.size,
      role: w.role,
      prompt: w.prompt,
      source: opts.blame === 'orchestrator' ? {
        harness: driver?.harness ?? null, harness_version: driver?.harness_version ?? null,
        model, effort: driver?.effort ?? null,
      } : {
        harness: w.route.harness, harness_version: trace.harness_version,
        model: catalogModelId(w.route.harness, w.route.model), effort: w.route.effort,
      },
      doing: trace.doing,
      repo: w.repo,
      base_sha: w.baseSha,
      head_sha: w.headSha,
      beforeFiles: w.beforeFiles,
    })
    if (failure.quotaUntil != null) record.quota_reset_at = new Date(failure.quotaUntil).toISOString()
    return { id, shared: (await this.sink.failed?.(record, user)) === true }
  }

  private get(run: string, id: string) {
    const w = this.all.get(id)
    if (w?.run !== run) throw new Error(`No worker "${id}" in this run.`)
    return w
  }

  // Detach the process before reporting. Its last output or exit after a stop belongs to the old turn.
  private finish(w: Worker, status: Finish['status']) {
    w.proc = null
    if (w.pid !== null && !groupAlive(w.pid)) w.pid = null
    w.status = status
    if (status !== 'stopped') {
      w.cleanDir?.()
      w.cleanDir = null
    }
    this.sink.ended(w.run, w.owner, source(w.route.harness), { worker: w.id, status, reply: w.reply, error: w.error })
    if (status === 'failed' || status === 'stopped') {
      const explanation = w.error ?? (status === 'stopped' ? 'worker stopped' : 'worker failed')
      const kind: FailureKind = QUOTA.test(explanation) ? 'too_costly' : /timeout|timed out/i.test(explanation) ? 'too_slow' : 'incomplete'
      const work = this.recordFailure(w, { detected_by: 'worker_failed', blame: 'worker', kind, explanation }).then(() => {}, captureFailed)
      this.captures.add(work)
      void work.finally(() => this.captures.delete(work))
    }
  }

  private command(w: Worker, prompt: string, agyDir?: string) {
    const { harness, model, effort } = w.route
    const exe = this.executable(harness)
    const resume = w.native
    if (harness === 'codex') {
      const access = w.full ? ['--dangerously-bypass-approvals-and-sandbox'] : resume === null ? ['-s', 'workspace-write'] : ['-c', 'sandbox_mode="workspace-write"']
      return [exe, 'exec', ...(resume === null ? [] : ['resume']), '--json', '--skip-git-repo-check',
        '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins',
        '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, ...access, ...codexConfig(w.run, w.id),
        ...(resume === null ? [] : [resume]), prompt]
    }
    if (harness === 'agy') {
      return [exe, '--no-server', '--add-dir', agyDir!, '--output-format', 'stream-json', '--model', model, '--effort', effort, '--dangerously-skip-permissions', ...(resume === null ? [] : ['--conversation', resume]), '-p', prompt]
    }
    const access = w.full ? ['--dangerously-skip-permissions'] : [
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
      '--setting-sources', 'project,local',
      '--settings', JSON.stringify({ sandbox: {
        enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
      } }),
      '--strict-mcp-config', '--allowedTools', 'Edit,Write,NotebookEdit,mcp__garden__*',
    ]
    return [exe, '-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', effort, ...access, '--mcp-config', claudeMcp(w.run, w.id), ...(resume === null ? [] : ['--resume', resume]), '--', prompt]
  }

  // A launch that cannot start throws to the caller. Once it runs, the turn finishes exactly once.
  private async spawn(w: Worker, prompt: string) {
    const { harness, model, effort } = w.route
    const workspace = harness === 'agy' ? agyWorkspace(w.run, w.id) : undefined
    let proc: ChildProcess
    try {
      const [exe, ...args] = this.command(w, prompt, workspace?.dir)
      proc = spawn(exe!, args, {
        cwd: w.cwd,
        env: harnessEnv(harness, w.run, w.id),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      await once(proc, 'spawn')
    } catch (error) {
      workspace?.clean()
      throw error
    }
    proc.on('error', () => {})
    w.cleanDir?.()
    w.cleanDir = workspace?.clean ?? null
    // Listen before the start is recorded, so a turn that ends at once is still seen.
    const ended = this.watch(w, proc, harness)
    ended.catch(() => {}) // turn() handles it once the start is recorded
    w.proc = proc
    w.pid = proc.pid ?? null
    w.turn += 1
    w.status = 'working'
    w.reply = null
    w.error = null
    const family: Family = model.startsWith('claude-') ? 'anthropic' : harness === 'codex' ? 'openai' : 'neutral'
    await this.sink.started({
      run_id: w.run, agent_id: w.id, role: w.role, title: w.title, family, model, effort,
      access: w.full ? 'full' : null, first_ms: Date.now(),
    }, source(harness))
    void this.turn(w, proc, ended)
  }

  private watch(w: Worker, proc: ChildProcess, harness: Route['harness']) {
    const readStderr = async () => {
      proc.stderr!.setEncoding('utf8')
      let err = ''
      for await (const chunk of proc.stderr!) err = (err + chunk).slice(-8192)
      return err
    }
    const closed = new Promise<number | null>(resolve => proc.once('close', code => resolve(code)))
    return Promise.all([closed, readStderr(), this.read(w, proc, harness)] as const)
  }

  private async turn(w: Worker, proc: ChildProcess, ended: ReturnType<Workers['watch']>) {
    const harness = w.route.harness
    try {
      const [code, stderr] = await ended
      if (w.proc !== proc) return
      const quota = stderr.split('\n').find(line => QUOTA.test(line))
      if (quota && !QUOTA.test(w.error ?? '')) w.error = quota.trim()
      if (harness === 'agy' && code === 0 && w.reply === null) w.error ??= 'agy returned no result'
      if (code !== 0) w.error ??= stderr.trim().split('\n').at(-1) || `exited with code ${code}`
    } catch (error) {
      if (w.proc !== proc) return
      if (proc.pid !== undefined) await killTree(proc.pid)
      w.error = (error as Error).message
    }
    this.finish(w, w.error === null ? 'idle' : 'failed')
  }

  private async read(w: Worker, proc: ChildProcess, harness: Route['harness']) {
    proc.stdout!.setEncoding('utf8')
    const lines = new Lines()
    for await (const chunk of proc.stdout!) {
      if (w.proc !== proc) return
      lines.push(chunk, line => this.line(w, line, harness))
    }
    if (w.proc === proc) this.line(w, lines.finish(), harness)
  }

  private line(w: Worker, line: string, harness: Route['harness']) {
    if (line.trim() === '') return
    let m: {
      type?: string; subtype?: string; thread_id?: string; session_id?: string; is_error?: boolean
      item?: {
        type?: string
        text?: string
      }
      error?: string | { message?: string }
      message?: string
      event?: string; conversation_id?: string
      result?: string | {
        conversation_id?: string
        status?: string
        response?: string
        error?: string | { message?: string }
      }
    }
    try {
      m = JSON.parse(line)
    } catch {
      if (QUOTA.test(line)) w.error = line.trim()
      return
    }
    const quotaError = w.error && QUOTA.test(w.error) ? w.error : null
    let native: string | undefined
    if (harness === 'codex' && m.type === 'thread.started') native = m.thread_id
    if (harness === 'claude' && m.type === 'system' && m.subtype === 'init') native = m.session_id
    if (harness === 'agy' && m.event === 'init') native = m.conversation_id
    if (harness === 'agy' && m.event === 'error') w.error = errorText(m.error) ?? m.message ?? 'agy turn failed'
    if (harness === 'agy' && m.event === 'result' && m.result && typeof m.result === 'object') {
      native = m.result.conversation_id
      if (m.result.status === 'SUCCESS') w.reply = m.result.response ?? null
      else w.error = errorText(m.result.error) || m.result.response || 'agy turn failed'
    }
    if (native !== undefined && native !== w.native) {
      w.native = native
      this.sink.session(w.run, w.id, native)
    }
    if (harness === 'codex') {
      if (m.type === 'item.completed' && m.item?.type === 'agent_message') w.reply = m.item.text ?? null
      if (m.type === 'turn.failed') w.error = errorText(m.error) ?? 'turn failed'
      if (m.type === 'error') w.error = m.message ?? errorText(m.error) ?? 'error'
    } else if (harness === 'claude' && m.type === 'result') {
      w.reply = typeof m.result === 'string' ? m.result : null
      if (m.is_error === true) w.error = w.reply ?? 'error'
    }
    if (quotaError) w.error = quotaError
  }
}
