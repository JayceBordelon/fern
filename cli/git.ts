// Git runs in the daemon, always in the workspace assigned at worker_start.
const SHA = /^[0-9a-f]{40}$/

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

async function git(cwd: string, ...args: string[]) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_(AUTHOR_|COMMITTER_|DIR$|WORK_TREE$|INDEX_FILE$|COMMON_DIR$)/.test(key)) delete env[key]
  }
  const proc = Bun.spawn(['git', ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  if (code !== 0) throw new Error(err.trim() || out.trim() || `git ${args[0]} failed`)
  return out.trim()
}

async function head(cwd: string) {
  const sha = await git(cwd, 'rev-parse', '--verify', 'HEAD')
  if (!SHA.test(sha)) throw new Error('Invalid Git commit ID.')
  return sha
}

export async function inspectGit(cwd: string) {
  const [base_sha, remote] = await Promise.all([
    head(cwd).catch(() => null),
    git(cwd, 'remote', 'get-url', 'origin').catch(() => null),
  ])
  return { base_sha, repo: remote && normalizeRemote(remote) }
}

export async function commit(cwd: string, message: string) {
  const inside = await git(cwd, 'rev-parse', '--is-inside-work-tree').catch(() => null)
  if (inside !== 'true') throw new Error('Worker workspace is outside a Git working tree.')
  await git(cwd, 'add', '-A')
  await git(cwd, 'commit', '-m', message)
  return head(cwd)
}

export async function captureHeadSha(cwd: string, id: string) {
  const stash = await git(cwd, 'stash', 'create')
  if (!stash) return head(cwd)
  await git(cwd, 'update-ref', `refs/fern/${id}`, stash)
  return stash
}
