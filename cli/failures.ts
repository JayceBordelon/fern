// Failure capture, normalization and router mapping for Fern's hosted failures table.
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Harness } from './config'
import { TASKS } from './router'
import type { Failure as RouterFailure, Size, Task } from './router'
import type { Kind } from './types'

const NS_FAILURE = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a05'
const SHA = /^[0-9a-f]{40}$/
const MAX_DOING_BYTES = 4096
const MAX_OUTPUT_BYTES = 65_536
const SNAP_MAX_FILES = 200
const SNAP_MAX_FILE_BYTES = 32 * 1024
const SNAP_MAX_TOTAL_BYTES = 512 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', '.tools'])

export const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$/
export const FAILURE_KINDS = ['wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly'] as const
export type FailureKind = (typeof FAILURE_KINDS)[number]
export const BLAMES = ['worker', 'orchestrator'] as const
export type Blame = (typeof BLAMES)[number]
export const DETECTED_BY = ['follow_up', 'retry', 'worker_failed', 'user'] as const
export type DetectedBy = (typeof DETECTED_BY)[number]

const ERROR_CODES = new Set([
  'permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed',
  'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown',
])

export const errorCode = (value: unknown) => typeof value === 'string' && ERROR_CODES.has(value) ? value : null

export const ROLE_TO_TASK: Readonly<Record<string, Task>> = {
  explorer: 'explore',
  researcher: 'research',
  implementer: 'implement',
  'implementer-hard': 'implement_hard',
  reviewer: 'review',
  'long-horizon': 'long_horizon',
  'quick-lookup': 'quick',
}

export type DoingStep = {
  kind: Kind
  ms: number
  tool?: string
  outcome?: 'ok' | 'failed'
  error_code?: string
}

export type TraceEvent = {
  ts_ms: number
  kind: Kind
  tool: string | null
  ok: number | null
  error_code?: string | null
  harness_version?: string | null
}

export type FailureRecord = {
  id: string
  occurred_at: string
  harness: string | null
  harness_version: string | null
  model: string | null
  effort: string | null
  role: string | null
  size: Size | null
  task: Task | null
  prompt: string | null
  doing: DoingStep[]
  blame: Blame
  detected_by: DetectedBy
  kind: FailureKind
  explanation: string | null
  repo: string | null
  base_sha: string | null
  head_sha: string | null
  output: string | null
}

export type GitInfo = {
  repo: string | null
  base_sha: string | null
  common_dir: string | null
}

export type FileSnap = Map<string, string>

export type DriverInfo = {
  harness: Harness | null
  harness_version: string | null
  model: string | null
  effort: string | null
}

export type CaptureInput = {
  run: string
  worker: string
  turn: number
  at: number
  cwd: string
  task: Task
  size: Size
  role: string
  prompt: string
  workerHarness: Harness
  workerHarnessVersion: string | null
  workerModel: string
  workerEffort: string
  driver: DriverInfo | null
  doing: DoingStep[]
  blame: Blame
  detected_by: DetectedBy
  kind: FailureKind
  explanation: string | null
  repo: string | null
  base_sha: string | null
  reply: string | null
  error: string | null
  beforeFiles: FileSnap | null
}

// RFC 4122 UUID v5 (SHA-1) in lowercase hex.
function uuid5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function failureUuid(run: string, worker: string, turn: number, detectedBy: DetectedBy): string {
  return uuid5(NS_FAILURE, `${run}/${worker}/${turn}/${detectedBy}`)
}

export function normalizeHarness(source: string | null | undefined): Harness | null {
  if (source === 'claude' || source === 'claude-code') return 'claude'
  if (source === 'codex') return 'codex'
  if (source === 'agy' || source === 'antigravity') return 'agy'
  return null
}

export function catalogModelId(harness: string | null | undefined, model: string | null | undefined): string | null {
  if (typeof model !== 'string' || model.trim() === '') return null
  if (normalizeHarness(harness) === 'agy' && model.startsWith('claude-')) return `agy:${model}`
  return model
}

export function toRouterFailure(row: {
  harness?: unknown
  model?: unknown
  task?: unknown
  role?: unknown
  occurred_at?: unknown
  blame?: unknown
}): RouterFailure | null {
  if (row.blame !== 'worker' && row.blame !== 'orchestrator') return null
  const at = typeof row.occurred_at === 'string' ? Date.parse(row.occurred_at) : Number.NaN
  if (!Number.isFinite(at)) return null
  let task: Task | undefined
  if (typeof row.task === 'string' && TASKS.includes(row.task as Task)) task = row.task as Task
  else if (typeof row.role === 'string' && row.role in ROLE_TO_TASK) task = ROLE_TO_TASK[row.role]
  if (task === undefined) return null
  const model = catalogModelId(typeof row.harness === 'string' ? row.harness : null, typeof row.model === 'string' ? row.model : null)
  if (model === null) return null
  return { model, task, at, blame: row.blame }
}

// Read newest first so the latest steps survive the size limit.
export function buildDoing(startMs: number, events: Iterable<TraceEvent>): { harness_version: string | null; doing: DoingStep[] } {
  const steps: DoingStep[] = []
  let harness_version: string | null = null
  let bytes = 2
  for (const e of events) {
    if (harness_version === null && e.harness_version && IDENT.test(e.harness_version)) harness_version = e.harness_version
    const tool = e.kind === 'tool' && e.tool && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(e.tool) ? e.tool : undefined
    const outcome = e.ok === 1 ? 'ok' : e.ok === 0 ? 'failed' : undefined
    const code = outcome === 'failed' ? errorCode(e.error_code) ?? undefined : undefined
    const ms = Math.max(0, Math.min(2_147_483_647, e.ts_ms - startMs))
    const step: DoingStep = { kind: e.kind, ms, ...(tool ? { tool } : {}), ...(outcome ? { outcome } : {}), ...(code ? { error_code: code } : {}) }
    bytes += JSON.stringify(step).length + (steps.length ? 1 : 0)
    if (bytes > MAX_DOING_BYTES) break
    steps.push(step)
  }
  return { harness_version, doing: steps.reverse() }
}

export function normalizeRemote(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed)
      const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '')
      if (url.protocol === 'file:') return path || null
      const clean = `${url.host}${path}`
      return clean || null
    } catch {
      return null
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed)
  if (scp) {
    const path = scp[2]!.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '')
    return path ? `${scp[1]}/${path}` : scp[1]!
  }
  const clean = trimmed.replace(/\/+$/, '').replace(/\.git$/, '')
  return clean || null
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(['git', ...args], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    return code === 0 ? out.trim() : null
  } catch {
    return null
  }
}

function realOrResolved(cwd: string, target: string) {
  const abs = resolve(cwd, target)
  try { return realpathSync(abs) } catch { return abs }
}

// Inspect a workspace at worker_start for git repo metadata and worktree common dir.
export async function inspectGit(cwd: string): Promise<GitInfo> {
  const [head, remote, dirs] = await Promise.all([
    git(cwd, ['rev-parse', 'HEAD']),
    git(cwd, ['remote', 'get-url', 'origin']),
    git(cwd, ['rev-parse', '--git-dir', '--git-common-dir']),
  ])
  const base_sha = head !== null && SHA.test(head) ? head : null
  const repo = remote !== null ? normalizeRemote(remote) : null
  let common_dir: string | null = null
  if (dirs !== null) {
    const [gitDir, commonDir] = dirs.split('\n').map(line => line.trim())
    if (gitDir && commonDir) {
      const absGit = realOrResolved(cwd, gitDir)
      const absCommon = realOrResolved(cwd, commonDir)
      if (absGit !== absCommon) common_dir = absCommon
    }
  }
  return { repo, base_sha, common_dir }
}

// Capture uncommitted tracked changes via git stash create pinned at refs/fern/<id>, else HEAD.
export async function captureHeadSha(cwd: string, id: string): Promise<string | null> {
  const stash = await git(cwd, ['stash', 'create'])
  if (stash !== null && SHA.test(stash)) {
    const pinned = await git(cwd, ['update-ref', `refs/fern/${id}`, stash])
    if (pinned !== null) return stash
  }
  const head = await git(cwd, ['rev-parse', 'HEAD'])
  return head !== null && SHA.test(head) ? head : null
}

export async function snapshotFiles(cwd: string): Promise<FileSnap> {
  const snap: FileSnap = new Map()
  let total = 0
  const walk = async (dir: string): Promise<void> => {
    if (snap.size >= SNAP_MAX_FILES || total >= SNAP_MAX_TOTAL_BYTES) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (snap.size >= SNAP_MAX_FILES || total >= SNAP_MAX_TOTAL_BYTES) break
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      let file
      try { file = await open(full, 'r') } catch { continue }
      try {
        const st = await file.stat()
        if (st.size > SNAP_MAX_FILE_BYTES || total + st.size > SNAP_MAX_TOTAL_BYTES) continue
        const buf = Buffer.allocUnsafe(st.size)
        let read = 0
        while (read < st.size) {
          const res = await file.read(buf, read, st.size - read, read)
          if (!res.bytesRead) break
          read += res.bytesRead
        }
        const slice = buf.subarray(0, read)
        if (slice.includes(0)) continue
        const rel = relative(cwd, full).split(sep).join('/')
        snap.set(rel, slice.toString('utf8'))
        total += read
      } catch {
        // Skip unreadable files.
      } finally {
        await file.close()
      }
    }
  }
  await walk(cwd)
  return snap
}

function fileDiff(rel: string, before: string | undefined, after: string | undefined): string {
  const oldLines = before === undefined ? [] : before.split('\n')
  const newLines = after === undefined ? [] : after.split('\n')
  const out = [`--- ${before === undefined ? '/dev/null' : `a/${rel}`}`, `+++ ${after === undefined ? '/dev/null' : `b/${rel}`}`]
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++
  let endOld = oldLines.length - 1
  let endNew = newLines.length - 1
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--
    endNew--
  }
  for (let i = start; i <= endOld; i++) out.push(`-${oldLines[i]}`)
  for (let i = start; i <= endNew; i++) out.push(`+${newLines[i]}`)
  return out.join('\n')
}

export async function diffFiles(cwd: string, before: FileSnap): Promise<string> {
  const after = await snapshotFiles(cwd)
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const chunks: string[] = []
  for (const rel of paths) {
    const prev = before.get(rel)
    const next = after.get(rel)
    if (prev === next) continue
    chunks.push(fileDiff(rel, prev, next))
  }
  return chunks.join('\n\n')
}

export function gzipBase64(text: string): string {
  return Buffer.from(gzipSync(Buffer.from(text, 'utf8'))).toString('base64')
}

// Gzip text and cap the compressed payload at maxBytes (default 64 KiB) so it always passes server limits.
export function gzipOutput(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  const content = text.length > 0 ? text : '(no output)'
  const full = gzipSync(Buffer.from(content, 'utf8'))
  if (full.byteLength <= maxBytes) return Buffer.from(full).toString('base64')
  const marker = '\n...[truncated]'
  let lo = 0
  let hi = content.length
  let best = gzipSync(Buffer.from(marker, 'utf8'))
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    let cut = mid
    if (cut > 0 && cut < content.length) {
      const code = content.charCodeAt(cut - 1)
      if (code >= 0xd800 && code <= 0xdbff) cut--
    }
    const candidate = gzipSync(Buffer.from(content.slice(0, cut) + marker, 'utf8'))
    if (candidate.byteLength <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return Buffer.from(best).toString('base64')
}

export async function buildFailure(input: CaptureInput): Promise<FailureRecord> {
  const id = failureUuid(input.run, input.worker, input.turn, input.detected_by)
  const occurred_at = new Date(input.at).toISOString()
  const isOrchestrator = input.blame === 'orchestrator'
  const harness = isOrchestrator ? (input.driver?.harness ?? null) : input.workerHarness
  const harness_version = isOrchestrator ? (input.driver?.harness_version ?? null) : input.workerHarnessVersion
  const rawModel = isOrchestrator ? (input.driver?.model ?? null) : input.workerModel
  const model = catalogModelId(harness, rawModel)
  const effort = isOrchestrator ? (input.driver?.effort ?? null) : input.workerEffort
  const prompt = input.prompt.length > 0 ? gzipBase64(input.prompt) : null
  const explanation = input.explanation !== null && input.explanation.trim() !== '' ? input.explanation : null

  let repo: string | null = null
  let base_sha: string | null = null
  let head_sha: string | null = null
  let output: string | null = null

  if (input.repo !== null && input.base_sha !== null) {
    const head = await captureHeadSha(input.cwd, id)
    if (head !== null) {
      repo = input.repo
      base_sha = input.base_sha
      head_sha = head
    }
  }
  if (repo === null) {
    const diff = input.beforeFiles !== null ? await diffFiles(input.cwd, input.beforeFiles) : ''
    const parts: string[] = []
    if (input.reply !== null && input.reply.length > 0) parts.push(input.reply)
    else if (input.error !== null && input.error.length > 0) parts.push(input.error)
    if (diff.length > 0) parts.push(`--- files ---\n${diff}`)
    output = gzipOutput(parts.join('\n\n'))
  }

  return {
    id,
    occurred_at,
    harness,
    harness_version,
    model,
    effort,
    role: input.role,
    size: input.size,
    task: input.task,
    prompt,
    doing: input.doing,
    blame: input.blame,
    detected_by: input.detected_by,
    kind: input.kind,
    explanation,
    repo,
    base_sha,
    head_sha,
    output,
  }
}
