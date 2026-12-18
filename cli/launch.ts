// `fern start` and `fern login`: Fern's own sign-in first, then a harness on a profile's account, its telemetry
// and the garden's MCP server wired in, and optionally the garden beside it in tmux or a Ghostty split.
import { existsSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { harnessLogins, signedIn } from './account'
import type { Profile } from './config'
import { loadProfiles } from './config'
import { ensureDaemon } from './daemon'
import { agyMcp, claudeMcp, claudePermissions, codexConfig, harnessEnv, need, self } from './harness'
import { addProfile } from './profiles'

export type Session = 'new' | 'continue' | 'resume'
export type StartOpts = {
  profile?: string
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

async function pickProfile(name: string | undefined): Promise<Profile> {
  const profiles = loadProfiles()
  if (profiles.length === 0) throw new Error('fern: no profiles yet. Add one with: fern profiles add <name> --harness claude|codex|agy')
  if (name !== undefined) {
    const found = profiles.find(p => p.name === name)
    if (found === undefined) throw new Error(`fern: no profile named ${name}. See fern profiles.`)
    return found
  }
  if (profiles.length === 1) return profiles[0]!
  return profiles[await ask('Which profile?', profiles.map(p => `${p.name} (${p.harness}, ${p.label})`))]!
}

export function harnessCommand(profile: Profile, run: string, session: Session, args: readonly string[]) {
  if (profile.harness === 'claude') {
    const resume = session === 'continue' ? ['--continue'] : session === 'resume' ? ['--resume'] : []
    return [need('claude'), ...claudePermissions(profile.permissions), '--mcp-config', claudeMcp(run), ...resume, ...args]
  }
  if (profile.harness === 'agy') {
    // An embedded server keeps MCP servers in this session's environment. Agent View is agy's own conversation picker.
    const resume = session === 'continue' ? ['--continue'] : session === 'resume' ? ['agentview'] : []
    return [need('agy'), '--no-server', ...resume, ...args]
  }
  const resume = session === 'continue' ? ['resume', '--last'] : session === 'resume' ? ['resume'] : []
  return [need('codex'), ...resume, ...codexConfig(run), ...args]
}

function registerAgyMcp() {
  const out = Bun.spawnSync(agyMcp(), { stdout: 'ignore', stderr: 'pipe' })
  if (out.exitCode !== 0) throw new Error(`fern: agy mcp add garden failed: ${out.stderr.toString().trim()}`)
}

const ACCESS = {
  claude: (p: Profile) => `permissions ${p.permissions}`,
  codex: (p: Profile) => `codex config in ${p.config_dir ?? 'the default CODEX_HOME'}`,
  agy: () => "agy's own settings",
}

// Only split when the daemon confirms that no viewer is connected.
// Inside tmux, the pane belongs to tmux even when Ghostty hosts it.
export function gardenAction(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, viewers: number | undefined, noGarden = false) {
  if (noGarden || viewers !== 0) return 'skip'
  if (env.TMUX) return 'tmux'
  if (platform === 'darwin' && env.TERM_PROGRAM === 'ghostty') return 'ghostty'
  return 'hint'
}

export const GHOSTTY_SCRIPT = `tell application "Ghostty"
  set chatTerminal to focused terminal of selected tab of front window
  set cfg to new surface configuration
  set command of cfg to "fern garden"
  split chatTerminal direction right with configuration cfg
  focus chatTerminal
end tell`

function splitGarden(terminal: 'tmux' | 'ghostty') {
  const pane = process.env.TMUX_PANE
  const command = terminal === 'tmux'
    ? ['tmux', 'split-window', '-h', '-d', ...(pane ? ['-t', pane] : []), ...self(), 'garden']
    : ['osascript', '-e', GHOSTTY_SCRIPT]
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
  const profile = await pickProfile(opts.profile)
  const session = opts.session ?? (opts.profile === undefined && process.stdin.isTTY ? (['new', 'continue', 'resume'] as const)[await ask('Which session?', ['a new one', 'continue the last one', 'pick a recent one'])]! : 'new')
  const run = newRun()
  const cmd = harnessCommand(profile, run, session, opts.args)
  if (profile.harness === 'agy') registerAgyMcp()
  const { viewers } = await ensureDaemon()
  const action = gardenAction(process.platform, process.env, viewers, opts.noGarden)
  if (action === 'hint') console.error('Open the garden beside this: fern garden')
  else {
    if (action !== 'skip') splitGarden(action)
    console.error(`fern: ${profile.name} on ${profile.harness} · ${ACCESS[profile.harness](profile)} · run ${run}`)
  }
  const child = Bun.spawn(cmd, { env: harnessEnv(profile.harness, profile, run), stdio: ['inherit', 'inherit', 'inherit'] })
  process.on('SIGINT', () => {})
  process.exit(await child.exited)
}

// The Antigravity profile is the one named agy. Its first use adds it like fern profiles add would.
export async function agy(opts: Omit<StartOpts, 'profile'>) {
  const found = loadProfiles().find(p => p.name === 'agy')
  if (found !== undefined && found.harness !== 'agy') throw new Error(`fern: the profile named agy runs ${found.harness}. Remove or rename it, or start agy with fern start <profile>.`)
  if (found === undefined) addProfile('agy', { harness: 'agy' })
  return start({ ...opts, profile: 'agy' })
}

export async function login(name: string | undefined) {
  if (name === undefined) throw new Error('fern: name the profile to log in: fern login <profile>')
  const profile = await pickProfile(name)
  if (profile.config_dir !== null && !existsSync(profile.config_dir)) mkdirSync(profile.config_dir, { recursive: true })
  const cmd = profile.harness === 'claude' ? [need('claude'), 'auth', 'login'] : [need(profile.harness), 'login']
  const child = Bun.spawn(cmd, { env: harnessEnv(profile.harness, profile, 'login'), stdio: ['inherit', 'inherit', 'inherit'] })
  process.exit(await child.exited)
}
