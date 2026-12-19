// One process per turn. Follow-ups resume the chosen harness, model and effort.
// The last reply stays in memory for the driver.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { loadRoles } from './config'
import { buildFailure, catalogModelId, inspectGit, snapshotFiles } from './failures'
import type { Blame, DetectedBy, DoingStep, DriverInfo, FailureKind, FailureRecord, FileSnap } from './failures'
import { agyWorkspace, claudeMcp, codexConfig, harnessEnv, need } from './harness'
import { cleanTitle } from './ingest'
import { Lines } from './lines'
import { route } from './router'
import type { Failure as RouterFailure, Route, Size, Task } from './router'
import type { Agent, Family } from './types'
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
  prompt: string
  route: Route
  full: boolean
  cwd: string
  repo: string | null
  baseSha: string | null
  gitCommonDir: string | null
  beforeFiles: FileSnap | null
  startedMs: number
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
  failures?(): readonly RouterFailure[]
  trace?(run: string, agent: string, startMs: number): Promise<{ harness_version: string | null; doing: DoingStep[] }>
  driver?(run: string): Promise<DriverInfo | null>
  noteFailure?(failure: RouterFailure): void
  failed?(record: FailureRecord): boolean | void | Promise<boolean | void>
}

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
    const currentFailures = this.sink.failures?.() ?? []
    const prev = this.retryCandidate(run, args.task, title)
    const rewritten = prev !== undefined && args.prompt.trim() !== prev.prompt.trim()

    let choice: Route
    let retryBlame: Blame | null = null
    if (prev !== undefined && !rewritten) {
      const shouldRecord = prev.capturedTurn !== prev.turn
      const prospective: RouterFailure[] = shouldRecord
        ? [...currentFailures, { model: catalogModelId(prev.route.harness, prev.route.model) ?? prev.route.model, task: prev.task, at: Date.now(), blame: 'worker' }]
        : [...currentFailures]
      choice = route(args.task, size, available, prospective, args.model)
      if (shouldRecord) retryBlame = 'worker'
    } else {
      choice = route(args.task, size, available, currentFailures, args.model)
      if (prev !== undefined) {
        const sameModel = choice.harness === prev.route.harness && choice.model === prev.route.model
        if (sameModel) retryBlame = 'orchestrator'
        else if (prev.capturedTurn !== prev.turn) retryBlame = 'worker'
      }
    }

    if (prev !== undefined) {
      prev.retried = true
      if (retryBlame !== null) {
        prev.capturedTurn = prev.turn
        await this.recordFailure(prev, {
          detected_by: 'retry',
          blame: retryBlame,
          kind: retryBlame === 'orchestrator' ? 'incomplete' : 'wrong_result',
          explanation: retryBlame === 'orchestrator' ? 'retried with rewritten brief' : 'retried task',
        })
      }
    }

    const cwd = args.cwd ?? process.cwd()
    const git = await inspectGit(cwd)
    const beforeFiles = git.repo !== null && git.base_sha !== null ? null : await snapshotFiles(cwd)
    const id = `w${this.next++}`
    const worker: Worker = {
      id, run, owner, task: args.task, size, role: role?.name ?? args.task, title, prompt: args.prompt, route: choice,
      full: args.full_access === true, cwd,
      repo: git.repo, baseSha: git.base_sha, gitCommonDir: git.common_dir, beforeFiles,
      startedMs: Date.now(), turn: 0, capturedTurn: 0, retried: false,
      native: null, status: 'working', reply: null, error: null, proc: null, pid: null, cleanDir: null,
    }
    const prompt = role ? `${role.preamble}\n\n${args.prompt}` : args.prompt
    await this.spawn(worker, prompt + MILESTONE_NOTE(id))
    this.all.set(id, worker)
    return { worker: id, status: 'working', ...choice }
  }

  async send(run: string, id: string, message: string) {
    const worker = this.get(run, id)
    if (worker.status === 'working') throw new Error(`${id} is still working. Wait for it to finish.`)
    if (worker.native === null) throw new Error(`${id} never started a session, so there is nothing to resume.`)
    if (worker.status === 'idle') {
      worker.capturedTurn = worker.turn
      await this.recordFailure(worker, { detected_by: 'follow_up', blame: 'worker', kind: 'incomplete', explanation: message })
    }
    await this.spawn(worker, message)
  }

  async reportFailure(run: string, id: string, kind: FailureKind, explanation: string, blame: Blame) {
    const worker = this.get(run, id)
    if (worker.owner !== null) throw new Error('Only the main driver can report a worker failure.')
    if (worker.status === 'working') throw new Error('Wait for the worker to finish before reporting a failure.')
    worker.capturedTurn = worker.turn
    return this.recordFailure(worker, { detected_by: 'user', blame, kind, explanation })
  }

  status(run: string, id: string) {
    const w = this.get(run, id)
    return { worker: id, title: w.title, status: w.status, role: w.role, ...w.route, access: w.full ? 'full' : 'workspace', session: w.native, reply: w.reply, error: w.error }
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
      if (w.status === 'working') this.finish(w, 'stopped', false)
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
      if (w.run === run && w.task === task && w.title === title && w.status !== 'working' && !w.retried) match = w
    }
    return match
  }

  private async recordFailure(
    w: Worker,
    opts: { detected_by: DetectedBy; blame: Blame; kind: FailureKind; explanation: string | null },
  ): Promise<{ record: FailureRecord; shared: boolean }> {
    const at = Date.now()
    const snap = { turn: w.turn, prompt: w.prompt, reply: w.reply, error: w.error }
    if (opts.blame === 'worker') {
      this.sink.noteFailure?.({
        model: catalogModelId(w.route.harness, w.route.model) ?? w.route.model,
        task: w.task,
        at,
        blame: 'worker',
      })
    }
    const [trace, driver] = await Promise.all([
      this.sink.trace?.(w.run, w.id, w.startedMs) ?? Promise.resolve({ harness_version: null, doing: [] }),
      opts.blame === 'orchestrator' ? (this.sink.driver?.(w.run) ?? Promise.resolve(null)) : Promise.resolve(null),
    ])
    const record = await buildFailure({
      run: w.run,
      worker: w.id,
      turn: snap.turn,
      at,
      cwd: w.cwd,
      task: w.task,
      size: w.size,
      role: w.role,
      prompt: snap.prompt,
      workerHarness: w.route.harness,
      workerHarnessVersion: trace.harness_version,
      workerModel: w.route.model,
      workerEffort: w.route.effort,
      driver,
      doing: trace.doing,
      blame: opts.blame,
      detected_by: opts.detected_by,
      kind: opts.kind,
      explanation: opts.explanation,
      repo: w.repo,
      base_sha: w.baseSha,
      reply: snap.reply,
      error: snap.error,
      beforeFiles: w.beforeFiles,
    })
    const shared = (await this.sink.failed?.(record)) === true
    return { record, shared }
  }

  private get(run: string, id: string) {
    const w = this.all.get(id)
    if (w?.run !== run) throw new Error(`No worker "${id}" in this run.`)
    return w
  }

  // Detach the process before reporting. Its last output or exit after a stop belongs to the old turn.
  private finish(w: Worker, status: Finish['status'], record = true) {
    w.proc = null
    if (w.pid !== null && !groupAlive(w.pid)) w.pid = null
    w.status = status
    if (status !== 'stopped') {
      w.cleanDir?.()
      w.cleanDir = null
    }
    this.sink.ended(w.run, w.owner, source(w.route.harness), { worker: w.id, status, reply: w.reply, error: w.error })
    if (record && (status === 'failed' || status === 'stopped')) {
      w.capturedTurn = w.turn
      const explanation = w.error ?? (status === 'stopped' ? 'worker stopped' : 'worker failed')
      const kind: FailureKind = /timeout|timed out/i.test(explanation) ? 'too_slow' : 'incomplete'
      const work = this.recordFailure(w, { detected_by: 'worker_failed', blame: 'worker', kind, explanation }).then(() => {}, () => {})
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
      const roots = !w.full && w.gitCommonDir !== null ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([w.gitCommonDir])}`] : []
      return [exe, 'exec', ...(resume === null ? [] : ['resume']), '--json', '--skip-git-repo-check', '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, ...access, ...roots, ...codexConfig(w.run, w.id), ...(resume === null ? [] : [resume]), prompt]
    }
    if (harness === 'agy') {
      return [exe, '--add-dir', agyDir!, '--output-format', 'stream-json', '--model', model, '--effort', effort, '--dangerously-skip-permissions', ...(resume === null ? [] : ['--conversation', resume]), '-p', prompt]
    }
    const access = w.full ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']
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
