// `fern start`: Fern's own sign-in first, then a harness on the user's own login, its telemetry
// and the garden's MCP server wired in, and optionally the garden beside it in tmux or a Ghostty split.
import { createInterface } from 'node:readline/promises'
import { harnessLogins, signedIn } from './account'
import type { Harness } from './config'
import { ensureDaemon } from './daemon'
import { claudeMcp, codexConfig, harnessEnv, need, self } from './harness'

export type Session = 'new' | 'continue' | 'resume'
export type StartOpts = {
  harness?: Harness
  session?: Session
  noGarden?: boolean
  args: string[]
}

export function newRun() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

async function ask(question: string, choices: readonly string[]) {
  if (!process.stdin.isTTY) throw new Error(`fern: ${question.toLowerCase()} Name it on the command line.`)
  console.log(question)
  choices.forEach((choice, i) => console.log(`  ${i + 1}. ${choice}`))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question('> ')
  rl.close()
  const n = Number(answer.trim())
  if (!Number.isInteger(n) || n < 1 || n > choices.length) throw new Error(`fern: pick a number from 1 to ${choices.length}.`)
  return n - 1
}

export function harnessCommand(harness: Harness, run: string, session: Session, args: readonly string[]) {
  if (harness === 'claude') {
    const resume = session === 'continue' ? ['--continue'] : session === 'resume' ? ['--resume'] : []
    return [need('claude'), '--mcp-config', claudeMcp(run), ...resume, ...args]
  }
  const resume = session === 'continue' ? ['resume', '--last'] : session === 'resume' ? ['resume'] : []
  return [need('codex'), ...resume, ...codexConfig(run), ...args]
}

// Only split when the daemon confirms that no viewer is connected.
// Inside tmux, the pane belongs to tmux even when Ghostty hosts it.
export function gardenAction(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, viewers: number | undefined, noGarden = false) {
  if (noGarden || viewers !== 0) return 'skip'
  if (env.TMUX) return 'tmux'
  if (platform === 'darwin' && env.TERM_PROGRAM === 'ghostty') return 'ghostty'
  return 'hint'
}

// Ghostty runs the command in a fresh login shell whose PATH may not reach fern, so pass absolute paths.
export function ghosttyScript(command: readonly string[]) {
  const shell = command.map(arg => `'${arg.replaceAll("'", `'\\''`)}'`).join(' ')
  return `tell application "Ghostty"
  set chatTerminal to focused terminal of selected tab of front window
  set cfg to new surface configuration
  set command of cfg to ${JSON.stringify(shell)}
  split chatTerminal direction right with configuration cfg
  focus chatTerminal
end tell`
}

function splitGarden(terminal: 'tmux' | 'ghostty') {
  const pane = process.env.TMUX_PANE
  const command = terminal === 'tmux'
    ? ['tmux', 'split-window', '-h', '-d', ...(pane ? ['-t', pane] : []), ...self(), 'garden']
    : ['osascript', '-e', ghosttyScript([...self(), 'garden'])]
  try {
    const out = Bun.spawnSync(command, { stdout: 'ignore', stderr: 'pipe' })
    if (out.exitCode !== 0) throw new Error(out.stderr.toString().trim())
  } catch (error) {
    console.error(`fern: could not open the garden in ${terminal}. ${(error as Error).message}`)
  }
}

export async function start(opts: StartOpts) {
  const { fresh } = await signedIn()
  if (fresh) await harnessLogins()
  const harness = opts.harness ?? 'claude'
  const session = opts.session ?? (opts.harness === undefined && process.stdin.isTTY ? (['new', 'continue', 'resume'] as const)[await ask('Which session?', ['a new one', 'continue the last one', 'pick a recent one'])]! : 'new')
  const run = newRun()
  const cmd = harnessCommand(harness, run, session, opts.args)
  const { viewers } = await ensureDaemon()
  const action = gardenAction(process.platform, process.env, viewers, opts.noGarden)
  if (action === 'hint') console.error('Open the garden beside this: fern garden')
  else {
    if (action !== 'skip') splitGarden(action)
    console.error(`fern: ${harness} · run ${run}`)
  }
  const child = Bun.spawn(cmd, { env: harnessEnv(harness, run), stdio: ['inherit', 'inherit', 'inherit'] })
  process.on('SIGINT', () => {})
  process.exit(await child.exited)
}
