import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

// Only the interactive driver gets this policy. Workers have their own role and instructions.
export const ORCHESTRATOR_PROMPT = `Lead through Fern. Start a Garden worker early for substantive tasks. Handle simple requests directly. Respect solo requests.

Parallelize independent work. Give each worker one goal, clear boundaries and a check. Let Fern route. Optionally consult routing_guide for model advice. Workers never delegate.

Check worker_status. Before retrying, report unrecorded failures once with report_failure. Blame the orchestrator for a bad brief. Use worker_send for corrections only.

Verify results, tests and Git SHAs yourself. Distinguish commits from snapshots. Respect permissions. Report blockers and verified outcomes.`

function appendPrompt(prior?: string) {
  if (prior?.includes(ORCHESTRATOR_PROMPT)) return prior
  return prior ? prior + '\n\n' + ORCHESTRATOR_PROMPT : ORCHESTRATOR_PROMPT
}

// Claude otherwise reuses the system prompt from the conversation's first request on resume.
export function claudeArgs(args: readonly string[]) {
  const flag = '--append-system-prompt'
  const out = [...args]
  let last = -1
  for (let i = 0; i < out.length && out[i] !== '--'; i++) {
    if (out[i] === flag || out[i]!.startsWith(flag + '=')) last = i
  }
  // Claude takes the last value when the caller supplies the flag more than once.
  if (last === -1) out.unshift(flag, ORCHESTRATOR_PROMPT)
  else if (out[last] === flag) out[last + 1] = appendPrompt(out[last + 1])
  else out[last] = flag + '=' + appendPrompt(out[last]!.slice(flag.length + 1))
  return ['--system-prompt-snapshot', 'off', ...out]
}

// Codex's -c replaces the whole setting. Ask Codex to resolve its trusted config layers first.
async function codexInstructions(exe: string, cwd: string, overrides: string[]) {
  const proc = Bun.spawn([exe, 'app-server', ...overrides], { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', timeout: 5000 })
  const send = (message: object) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  try {
    await send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fern', version: '1' } } })
    for await (const line of createInterface({ input: Readable.from(proc.stdout) })) {
      if (!line.trimStart().startsWith('{')) continue
      const msg = JSON.parse(line)
      if (msg.error) break
      if (msg.id === 1) {
        await send({ method: 'initialized' })
        await send({ id: 2, method: 'config/read', params: { cwd, includeLayers: false } })
      }
      if (msg.id === 2 && msg.result?.config) return {
        prior: msg.result.config.developer_instructions as string | null,
        source: msg.result.origins?.developer_instructions?.name?.type as string | undefined,
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error
  } finally {
    // Bun may flush a pending write on end() after Codex has closed its input.
    try {
      await proc.stdin.end()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error
    } finally {
      proc.kill()
      await proc.exited
    }
  }
  throw new Error('fern: could not read Codex developer instructions. Use --no-orchestrator to launch without the Fern prompt.')
}

export async function codexArgs(exe: string, args: readonly string[]) {
  let cwd = process.cwd()
  let profile: string | undefined
  const overrides: string[] = []
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      out.push(...args.slice(i))
      break
    }
    const flag = /^(-[Ccp]|--(?:cd|config|profile)(?:=|$))(.*)$/.exec(arg)
    if (!flag) { out.push(arg); continue }
    const key = flag[1]!.replace(/=$/, '')
    const value = arg === key ? args[++i] : flag[2]
    if (value === undefined) { out.push(arg); break }
    if (key === '-C' || key === '--cd') cwd = resolve(value)
    else if (key === '-p' || key === '--profile') profile = value
    else if (/^\s*["']?developer_instructions["']?\s*=/.test(value)) {
      overrides.push('-c', value)
      continue
    }
    out.push(arg)
    if (arg === key) out.push(value)
  }
  let { prior, source } = await codexInstructions(exe, cwd, overrides)
  // app-server does not accept -p. Profiles override user settings, below project and CLI flags.
  if (profile && /^[\w.-]+$/.test(profile) && !overrides.length && (!source || ['user', 'system', 'packagedDefaults'].includes(source))) {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const file = Bun.file(join(home, profile + '.config.toml'))
    if (await file.exists()) {
      const config = Bun.TOML.parse(await file.text()) as { developer_instructions?: string }
      prior = config.developer_instructions ?? prior
    }
  }
  return ['-c', 'developer_instructions=' + JSON.stringify(appendPrompt(prior ?? '')), ...out]
}
