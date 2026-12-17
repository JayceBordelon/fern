// `fern start` and `fern login`: a harness on a profile's account, its telemetry and the garden's MCP server wired
// in, and optionally the garden beside it in tmux or a Ghostty split.
import { existsSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import type { Profile } from './config'
import { loadProfiles } from './config'
import { claudeMcp, claudePermissions, codexConfig, harnessEnv, need, self } from './harness'
import { GARDEN_URL } from './paths'

export type Session = 'new' | 'continue' | 'resume'
export type StartOpts = { profile?: string; session?: Session; tmux?: boolean; ghostty?: boolean; args: string[] }

export function newRun() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

// Single quotes for a POSIX shell, which tmux and Ghostty both run commands through.
export function shellQuote(parts: readonly string[]) {
  return parts.map(part => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(' ')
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
  if (profiles.length === 0) throw new Error('fern: no profiles yet. Add one with: fern profiles add <name> --harness claude|codex')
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
  const resume = session === 'continue' ? ['resume', '--last'] : session === 'resume' ? ['resume'] : []
  return [need('codex'), ...resume, ...codexConfig(run), ...args]
}

async function gardenUp() {
  return fetch(`${GARDEN_URL}/health`).then(
    res => res.ok,
    () => false,
  )
}

// The garden in a Ghostty split to the right, through Ghostty's AppleScript (1.3 and later, macOS only).
export function ghosttyScript(command: string) {
  const quoted = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return [
    'tell application "Ghostty"',
    '  set cfg to new surface configuration',
    `  set command of cfg to "${quoted}"`,
    '  split (focused terminal of selected tab of front window) direction right with configuration cfg',
    'end tell',
  ].join('\n')
}

function ghosttySplit(gardenCommand: string) {
  if (process.platform !== 'darwin') throw new Error('fern: --ghostty uses Ghostty\'s AppleScript, which only macOS has. Split by hand and run fern garden there.')
  const out = Bun.spawnSync(['osascript', '-e', ghosttyScript(gardenCommand)], { stdout: 'pipe', stderr: 'pipe' })
  if (out.exitCode !== 0) {
    console.error(`fern: Ghostty would not split (${out.stderr.toString().trim()}). Split with your new_split keybind (cmd+d by default) and run: ${gardenCommand}`)
  }
}

export async function start(opts: StartOpts) {
  const profile = await pickProfile(opts.profile)
  const session = opts.session ?? (opts.profile === undefined && process.stdin.isTTY ? (['new', 'continue', 'resume'] as const)[await ask('Which session?', ['a new one', 'continue the last one', 'pick a recent one'])]! : 'new')
  const garden = shellQuote([...self(), 'garden'])
  if (opts.tmux === true) {
    need(profile.harness)
    if (Bun.which('tmux') === null) throw new Error('fern: --tmux needs tmux, which is not installed.')
    const inner = shellQuote([...self(), 'start', profile.name, `--${session}`, '--', ...opts.args])
    if (process.env.TMUX) {
      Bun.spawnSync(['tmux', 'split-window', '-h', '-d', garden])
    } else {
      const name = `fern-${newRun()}`
      const tmux = (...args: string[]) => {
        const out = Bun.spawnSync(['tmux', ...args], { stdout: 'inherit', stderr: 'inherit' })
        if (out.exitCode !== 0) throw new Error(`fern: tmux ${args[0]} failed`)
      }
      tmux('new-session', '-d', '-s', name, garden)
      tmux('split-window', '-h', '-b', '-t', name, inner)
      const attach = Bun.spawn(['tmux', 'attach-session', '-t', name], { stdio: ['inherit', 'inherit', 'inherit'] })
      process.exit(await attach.exited)
    }
  } else if (opts.ghostty === true) ghosttySplit(garden)
  else if (!(await gardenUp())) console.error('fern: no garden is running, so this session is not drawn. Run fern garden in another pane, or start with --tmux.')
  const run = newRun()
  const cmd = harnessCommand(profile, run, session, opts.args)
  const access = profile.harness === 'claude' ? `permissions ${profile.permissions}` : `codex config in ${profile.config_dir ?? 'the default CODEX_HOME'}`
  console.error(`fern: ${profile.name} on ${profile.harness} · ${access} · run ${run}`)
  const child = Bun.spawn(cmd, { env: harnessEnv(profile.harness, profile, run), stdio: ['inherit', 'inherit', 'inherit'] })
  process.on('SIGINT', () => {})
  process.exit(await child.exited)
}

export async function login(name: string | undefined) {
  if (name === undefined) throw new Error('fern: name the profile to log in: fern login <profile>')
  const profile = await pickProfile(name)
  if (profile.config_dir !== null && !existsSync(profile.config_dir)) mkdirSync(profile.config_dir, { recursive: true })
  const cmd = profile.harness === 'claude' ? [need('claude'), 'auth', 'login'] : [need('codex'), 'login']
  const child = Bun.spawn(cmd, { env: harnessEnv(profile.harness, profile, 'login'), stdio: ['inherit', 'inherit', 'inherit'] })
  process.exit(await child.exited)
}
